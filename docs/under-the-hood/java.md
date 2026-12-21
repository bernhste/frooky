# Under the Hood: Java Hooks

How frooky hooks methods of Java and Kotlin classes (`javaClass:` collections) on Android. What all hook kinds share, e.g. reloading, events and user scripts, is in [Under the Hood](./README.md). How to write Java hooks is in [Java Hook Declaration](../java-hook-declaration.md).

<!-- TOC -->

- [Overview](#overview)
- [Life of a Hook](#life-of-a-hook)
  - [Resolve the Class](#resolve-the-class)
  - [Resolve the Method](#resolve-the-method)
  - [Install the Hook](#install-the-hook)
  - [Workarounds for frida-java-bridge and ART](#workarounds-for-frida-java-bridge-and-art)
  - [Timing](#timing)
  - [Unhooking](#unhooking)
- [Filters](#filters)
  - [Caller Filters](#caller-filters)
  - [Inherited Methods](#inherited-methods)
  - [Danger Zone: Blocked Java Methods](#danger-zone-blocked-java-methods)
- [Decoders](#decoders)
- [Capture](#capture)
- [Stack Traces](#stack-traces)
- [Caching](#caching)

<!-- /TOC -->

## Overview

`JavaHookManager` resolves and installs Java hooks, with [frida-java-bridge](https://github.com/frida/frida-java-bridge). A Java hook declaration names a class (or a class pattern) and a method name; it installs one hook per overload it resolves to.

frooky hooks a Java method by replacing its implementation (`method.implementation = ...`): frida-java-bridge makes a native copy of the method's `ArtMethod` (the replacement) and routes ART's calls to a JavaScript function. The bridge allows one replacement per method, so frooky installs one **dispatcher** per overload (`HookedOverload`), which runs all the hooks on that overload, from every hook file, and calls the original method once.

A Java value is an object, so frooky decodes it by its runtime class where the declared type says little, e.g. a parameter declared as `java.lang.Object` or `java.util.Map` (see [Decoders](#decoders)).

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts)
- [`javaBlockedMethods.ts`](../../frooky/agent/src/android/hook/javaBlockedMethods.ts)
- [`javaClassResolver.ts`](../../frooky/agent/src/android/hook/javaClassResolver.ts), [`javaMethodResolver.ts`](../../frooky/agent/src/android/hook/javaMethodResolver.ts)

## Life of a Hook

```mermaid
flowchart LR
    decl(( )) -->|class| loaded{"in the default<br/>class loader?"}
    loaded -->|yes| found(["found"])
    loaded -->|no| tr["at targetReady: in every<br/>class loader the app has"]
    tr -->|yes| found
    tr -->|no| watch(["waiting: looked up in<br/>each new class loader"])
    watch -->|"a class loader<br/>that has it is created"| found
    pat(( )) -->|wildcard pattern| match["at targetReady: match the class<br/>names of every class loader,<br/>then of each new one"]
    match -->|a match| found
    match -->|no match| watch
    found --> m["the method by name,<br/>then its overloads"]
    m -->|exists| hooks(["one hook per overload"])
    m -->|missing| nf(["not found"])
```

### Resolve the Class

`JavaHookManager.resolveHooks()` groups the declarations by their class and looks each one up once, no matter how many hooks target it. frooky doesn't poll for classes and doesn't wait a fixed time for them: a class that isn't loaded yet is found when the app creates a class loader that has it.

A **Java class**, e.g. `javax.crypto.Cipher` or `org.owasp.mastestapp.MainActivity`, is looked up by `JavaClassResolver.find()`:

1. In the default class loader with `Java.use()`. It has the Android framework's classes, also before the app runs, so a framework class is found right away.
2. Otherwise at `targetReady`, in every class loader the app has by then (`Java.enumerateClassLoadersSync()`), e.g. the `PathClassLoader` with the app's own classes.
3. Otherwise the declaration is `waiting`. At `targetReady`, frooky watches the constructors of `BaseDexClassLoader` and its subclasses, which every class loader that reads dex files runs, and looks the class up in each new class loader while it is created, before any of its classes are used. The watch is an observer on the constructor's `HookedOverload`, which runs after the original constructor, next to any hooks on it.

In each of these places, a nested class written with `.` is tried with `$` as well, see [Nested Classes](../java-hook-declaration.md#nested-classes). [`inputJavaNames.ts`](../../frooky/agent/src/shared/inputParsing/inputJavaNames.ts) holds the rules for these names.

With `classLoader`, the class is only looked up in instances of that class loader class: frooky hooks its `loadClass(String)`, or the one it inherits, and checks each class it returns, before the app gets it.

A **wildcard pattern**, e.g. `org.owasp.*.HttpClient`, can match several classes. At `targetReady`, `matchPatterns()` matches it against the loaded classes and the class names in the dex files of every class loader, on a timer rather than the app's main thread, as it reads every class name of the app. The patterns of all declarations that wait for `targetReady` are matched in one pass, which lists the class loaders and class names once. It first looks for the fixed parts of a pattern in a name, which rules out most of the tens of thousands of names at little cost. After that, it matches the dex files of each new class loader while it is created, for the rest of the session, and with `classLoader` each class an instance of that class loader loads. The hooks of later matches are added to the same declaration, and a class that several class loaders return is hooked once. A pattern without a match by `targetReady` is `waiting` until its first match.

As soon as the class is found, frooky resolves the [method](#resolve-the-method) in it, in the same callback: for a class loader that is created later, on the app's thread, before the app uses its classes.

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`resolveHooks()`)
- [`javaClassResolver.ts`](../../frooky/agent/src/android/hook/javaClassResolver.ts) (`find()`, `matchPatterns()`)

### Resolve the Method

A **Java method** is resolved by `resolveMethodHooks()`:

1. It looks up the method by name on the class (`javaClass[method]`). frida-java-bridge returns a method dispatcher with all overloads of that name. A method name with a wildcard is matched against the methods the class declares itself, not inherited methods or constructors.
2. Without `params`, every overload is hooked, each as its own hook. Its parameters are built from the overload's argument types, e.g. `[B`, `int` or `java.lang.String`, each with the decoder settings of the declaration. The return type comes from the overload as well. So a Java hook needs no `params` or `returns` in the hook file.
3. With `params`, only the overload with these types is hooked (`method.overload(...types)`), with the parameters of the hook file. Array types (`byte[]`) were normalized to those of Frida (`[B`), and nested classes written with `.` and classes without their package (`String`) are compared with the argument types of the overloads. If it doesn't exist, the hook is skipped with a warning.

frida-java-bridge also finds a method that the class inherits, as a method of the class that declares it. frooky hooks it there, with a check for the class, see [Inherited Methods](#inherited-methods).

A method that doesn't exist, or a declaration whose `params` fit no overload, is logged as a warning, and the declaration is `not found`.

**Source:**

- [`javaMethodResolver.ts`](../../frooky/agent/src/android/hook/javaMethodResolver.ts) (`resolveMethodHooks()`, `resolveOverloads()`, `inheritingClass()`)

### Install the Hook

`registerHooks()` prepares each hook (`prepareHook()`): it resolves the decoders of its parameters and return value once (see [Decoders](#decoders)) and, for an inherited method, keeps a global reference to the class whose instances it records. Then it adds the hook to the overload's `HookedOverload`, which `hookedOverload()` creates and installs on the first hook of an overload:

1. It prepares the class's `ClassFactory` once per class loader (`prepareFactory()`): frida-java-bridge looks up `Class.isAssignableFrom()` and `Class.isInstance()` when it first converts a value of an object type, and that lookup builds strings with `StringBuilder`. With `StringBuilder` hooked, the lookup would run the hook again before it finishes.
2. It applies the [workarounds](#workarounds-for-frida-java-bridge-and-art) that have to run before the first hook and before a class's first hook.
3. It warns if the method is already replaced, e.g. by a `-l` script: frooky's dispatcher replaces the existing one, which no longer runs.
4. It replaces the method with the dispatcher (`installJavaHook()`) and repairs the replacement's access flags (`repairAccessFlags()`).

A `HookedOverload` has three lists, each replaced, never changed, so a call in progress keeps the ones it started with:

- **hooks:** the installed hooks of the overload, from every hook file.
- **observers:** run after the original method, e.g. `JavaClassResolver`'s look at each new class loader.
- **barriers:** run before the hooks and the original method, e.g. the wait that holds the app's main thread back at `targetReady` (`holdBack()`, see [Android](./README.md#android-targetready)).

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`registerHooks()`, `hookedOverload()`, `prepareFactory()`, `holdBack()`, `observe()`)

### Workarounds for frida-java-bridge and ART

Some hooks break the app with a plain frida-java-bridge hook that only calls the original method. `javaBridgeWorkarounds.ts` fixes these, one section each, with a repro:

- **Android 16:** A hook on an intrinsic or a precompiled boot image method overflows the stack, e.g. `String.equals()`
  - Fix: `repairAccessFlags()`: the replacement gets only the low access flags plus `kAccCompileDontBother`; the original's flags are restored on unhook
- **Android 12 and 13:** Hooks on a class that isn't initialized yet miss calls
  - Fix: `initializeClass()`: `Class.forName(name, true, loader)` before the class's first hook, which runs its static initializer on frooky's thread, earlier than the app would
- **Android 12 (any version possible):** A hook installed while a copying GC runs crashes the app on its first call
  - Fix: `awaitGcInstrumentation()`: before the first hook, hook and unhook a method nothing calls, which attaches the bridge's GC listeners, then wait until no GC runs
- **frida-java-bridge 7.1.0+:** Two methods with the same AOT code (e.g. a shared JNI trampoline), reverted out of order, corrupt it
  - Fix: `installJavaHook()` and `revertJavaHook()` count the users of each code address and patch it once
- **Android 15+ (`userfaultfd` GC):** Patching an `ArtMethod` or its `LinearAlloc` clone during MarkCompact compaction throws access violation
  - Fix: `installJavaHook()`, `repairAccessFlags()` and `revertJavaHook()` fault `ArtMethod` ranges in natively (`exceptions: "propagate"`) so ART's `SIGBUS` handler maps them
- **Android 15:** `Java.enumerateLoadedClassesSync()` deadlocks with class definition and the MarkCompact GC
  - Fix: `enumerateLoadedClassNames()` reads each class's descriptor natively inside ART's class visitor, used by `matchPatterns()`
- **All versions:** A hooked constructor with a generic parameter and a primitive array, e.g. of `KeyGenParameterSpec`, throws `ClassNotFoundException`
  - Fix: `Env.prototype.getArrayTypeName()` is wrapped to return the names of arrays (`[I` instead of `[Lint;`)

**Source:**

- [`javaBridgeWorkarounds.ts`](../../frooky/agent/src/android/javaBridgeWorkarounds.ts)

### Timing

Java hooks don't wait for `targetReady`, only lookups of classes that the default class loader doesn't have do:

| Class                                                          | Hooked                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A framework class, e.g. `javax.crypto.Cipher`                  | Right away, in stage 1 (paused at spawn), before `loadFrookyConfigs` returns |
| An app class, e.g. `org.owasp.mastestapp.MainActivity`         | At `targetReady`, before the app's main thread loads the `Application` class |
| A class of a class loader the app creates later, e.g. a plugin | While that class loader is created, before the app uses its classes          |

Between the resume and `targetReady` (stage 2), app classes stay `resolving`. See [Native Hooks: Timing on Android](./native.md#timing-on-android) for the stages and what native hooks do in each.

`targetReady` itself comes from a `Java.perform()` callback, and the hooks that wait for it are installed while frooky holds the app's main thread back, see [Android](./README.md#android-targetready).

### Unhooking

A Java method is reverted by setting its `implementation` back to `null` (`revertJavaHook()`) once no hook, observer or barrier is left on the overload, in reverse installation order (LIFO), so methods sharing an ART trampoline unwind cleanly. An overload that fails to unhook stays registered, and hooks added later run in its replacement.

Reverting drops frida-java-bridge's only reference to the replacement (its cloned `ArtMethod` and `NativeCallback`), but a thread can still be in it: one that ART already routed to the replacement, one inside the original method (which can block for any time), one waiting for the JS lock, or one returning through ART's JNI trampoline. A garbage collection then would crash that thread. So `RetiredReplacements` keeps each reverted replacement until no call is in it and none has finished for a while: the dispatcher counts the calls in flight and the ones that finished (`countCalls()`). Hot methods such as `StringBuilder.append()` are called by many threads at once, so unhooking them hits this. A replacement on a captured [stack](#stack-traces) that isn't read yet is kept too, as ART looks the method up when it writes the stack's text. The global reference to an inherited method's class is released the same way.

Before frooky detaches, `prepareDetach()` reverts every overload, also those `JavaClassResolver` observes, and waits up to 3s until every replacement is released; it warns if threads are still inside one, as the app may then crash when frooky detaches. Hooks resolved afterwards aren't installed.

**Sources:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`unregisterHooks()`, `revertUnused()`, `prepareDetach()`)
- [`retiredReplacements.ts`](../../frooky/agent/src/android/hook/retiredReplacements.ts)

## Filters

### Caller Filters

A Java hook has no native listener: frooky replaces the method's implementation with a JavaScript function, so every call enters JavaScript, also the calls a `callerFilter` drops. Its `callerFilter` is matched against each frame of the Java stack as `<class>.<method>`: the dispatcher passes the call to `PlatformStackTrace.build()` with `filterCallers`, which reads the Java stack (see [Stack Traces](#stack-traces)) and matches each frame except the hooked method itself on top. If no frame matches, or with `not` if one does, the call is dropped: it still runs the original method, without decoding or an event.

Normalization turns the text of a Java hook's `equals`, `startsWith` and `contains` into a regular expression (`toJavaCallerFilter()`), in which `.` also finds the `$` of a nested class and `$init` finds `<init>`.

So a Java `callerFilter` matches any caller up the stack, not only the direct one, and costs a walk of the Java stack per call. A hook with a `callerFilter` is treated like one that records a stack trace (`needsStackTrace`).

The names of the methods are only in the text of the stack, and writing it takes most of the time. So frooky remembers them: ART keeps the stack of a `Throwable` in its private field `backtrace` as the addresses of the methods (`ArtMethod`), which `stackMethods()` reads at once. `hasMatchingCaller()` looks up for each address whether the filter matches it. Only a stack with a method that frooky doesn't know yet is read as text, which has one frame per address, in the same order. An address can belong to another method later, so frooky keeps the classes of the known methods loaded, and forgets all methods before it frees the copy of a method that frida-java-bridge made for a hook. If ART keeps the stack in another way, every stack is read as text.

The walk needs the Java VM, so the filter can't be checked on a thread that isn't attached to the VM, or in an [unsafe context](#stack-traces), and these calls are dropped.

**Sources:**

- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts) (Java `callerFilter`)
- [`javaCallerFilter.ts`](../../frooky/agent/src/android/javaCallerFilter.ts) (`hasMatchingCaller()`, `forgetMethods()`)
- [`jni.ts`](../../frooky/agent/src/android/jni.ts) (`stackMethods()`)
- [`callerFilter.ts`](../../frooky/agent/src/shared/hook/callerFilter.ts) (`compileCallerFilter()`)
- [`inputJavaNames.ts`](../../frooky/agent/src/shared/inputParsing/inputJavaNames.ts) (`toJavaCallerFilter()`)

### Inherited Methods

frida-java-bridge finds a method that a class inherits as a method of the class that declares it, e.g. `put` of `java.util.HashMap` for a subclass `com.example.Headers`. A hook on it runs for the calls on every object of the declaring class, so it gets the class it was declared for (`inheritedBy`), and the dispatcher drops each call whose `this` isn't an instance of that class (`receiverClass.isInstance()`), before the stack trace and the decoders. Dropped calls count as filtered.

- If a class pattern also matches the declaring class, the inheriting class isn't hooked again: the declaring class's hook records these calls already.
- An inherited static method is skipped with a warning: a static call has no instance to tell the calls through the subclass apart by. Hook it on the declaring class.

See [`07_inherited_methods.yaml`](../examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

### Danger Zone: Blocked Java Methods

A few Java methods break the app however they are hooked, also with a plain Frida script that only calls the original method. Most of them look up their caller on the stack: frida-java-bridge calls the original method from its replacement of it, whose class is the hooked method's own class. These methods then see a boot class as their caller instead of the app's class. frooky drops hooks on them while it [normalizes the hook declarations](./README.md#host-validation-and-normalization), and logs a warning instead:

| Method                                                | Why                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `java.lang.String.$init`                              | ART runs each `String` constructor as a `java.lang.StringFactory` method, so the hook never runs. On Android 12, ART finds no `StringFactory` method for the hooked constructor and aborts the app.                                 |
| `java.lang.Object.$init`                              | Every object allocation in the runtime calls `Object.<init>`, so hooking it floods the event log and destabilizes ART.                                                                                                              |
| `java.lang.Object.getClass`                           | frida-java-bridge checks the type of an object with `Class.isInstance()`, which calls `getClass()` itself on Android 12 and 14, so the hook calls itself until the thread's stack overflows. On Android 13 it didn't crash the app. |
| `java.lang.Class.forName(String)`                     | It loads the class with its caller's class loader, which becomes the boot class loader: the app's classes aren't found (`ClassNotFoundException`).                                                                                  |
| `java.lang.System.loadLibrary`                        | It loads the library with its caller's class loader, which becomes the boot class loader: the app's libraries aren't found (`UnsatisfiedLinkError`).                                                                                |
| `newUpdater` of the `Atomic*FieldUpdater` classes     | It checks its caller's access to the field, and the caller becomes the updater class: it throws `IllegalAccessException` on private fields, e.g. those of Kotlin coroutines.                                                        |
| `VMStack.getStackClass2`, `Reflection.getCallerClass` | The hook adds a frame, so they return the wrong caller and e.g. `Class.forName()` doesn't find the app's classes. On Android 15, `getCallerClass` didn't break the app.                                                             |

The method is matched by the exact class name and, for `forName`, by the parameter types. A hook with `params` on a blocked overload is dropped while the hook declarations are normalized; a hook on every overload skips the blocked ones when the class is resolved (`resolveOverloads()`). Measured on Android 12 and 15 (x86_64). See [Blocked Functions](../startup-and-stability.md#blocked-functions) for the list with alternatives.

**Sources:**

- [`javaBlockedMethods.ts`](../../frooky/agent/src/android/hook/javaBlockedMethods.ts) (`BLOCKED_METHODS`, `findBlockedMethod()`)
- [`javaMethodResolver.ts`](../../frooky/agent/src/android/hook/javaMethodResolver.ts) (blocked overloads of a hook on every overload)

## Decoders

```mermaid
flowchart LR
    value(["parameter or<br/>return value"]) --> type{"declared<br/>type"}
    type -->|"e.g. int, String,<br/>byte[], int[]"| declared["declared decoder,<br/>fixed per hook"]
    type -->|"Java object, e.g.<br/>java.lang.Object"| ref["ReferenceTypeDecoder"]
    ref -->|"per value:<br/>runtime class"| runtime["runtime decoder: class,<br/>interface or toString()"]
```

`JavaDecoderResolver` picks each decoder when the hook is installed, from the value's declared type and its merged decoder settings. By default, without `decoder:`, the declared type decides, i.e. the type of the overload's parameter or return value. A **declared decoder** is fixed from then on. A **runtime decoder** is picked for each value while the hook runs, by the class of the object the app actually passes.

| Declared type                             |        Decoder         | Output                                                                                            |
| ----------------------------------------- | :--------------------: | ------------------------------------------------------------------------------------------------- |
| A primitive, `void` or `java.lang.String` |   `PrimitiveDecoder`   | The JSON value; a `long` is a decimal string to keep its 64-bit precision                         |
| A `byte[]` (`[B`)                         |   `ByteArrayDecoder`   | Printable UTF-8 text or hex (`byteFormat`), up to `maxLength` bytes                               |
| Any other array, e.g. `[I` (`int[]`)      |     `ArrayDecoder`     | The elements, up to `maxItems`                                                                    |
| Any other class, e.g. `java.lang.Object`  | `ReferenceTypeDecoder` | Decoded by the runtime decoder of the object's class, see below                                   |
| An interface, e.g. `java.util.Map`        | `ReferenceTypeDecoder` | Decoded by the runtime decoder of the object's class, e.g. `MapDecoder` for a `java.util.HashMap` |

`ReferenceTypeDecoder` picks the decoder based on the runtime class when it decodes a value that isn't `null`, e.g. `java.util.HashMap` for a parameter declared as `java.util.Map`. The choice is cached by the class name. `RuntimeClassName` ([`jni.ts`](../../frooky/agent/src/android/jni.ts)) only looks the name up if the object's class isn't that of the hook's last value. Like the text of a `java.lang.String` and the identity hash code of an event, it calls JNI directly, as the Java bridge takes 3 to 10 times as long. On a cache miss, it gets the class with `getClass()` and takes the first of:

1. The class decoder of the runtime class or of its nearest superclass with one, e.g. `IntentDecoder` for `android.content.Intent`, or `X509CertificateDecoder` and not `CertificateDecoder` for an X.509 certificate.
2. The decoder of the most specific interface the class implements, e.g. `MapDecoder` for `java.util.HashMap`. If it implements several unrelated interfaces with a decoder, the order of the registry decides and frooky logs a warning.
3. `toString()`, with `StringDecoder`.

Decoding calls Java methods of the app's objects, e.g. `toString()` or a getter, on the app's thread. These run without frooky's hooks (see [Capture an Event](./README.md#capture-an-event)). See [Decoders for Java Hooks](../decoders-java.md) for the class and interface decoders.

**Sources:**

- [`javaDecoderResolver.ts`](../../frooky/agent/src/android/decoders/javaDecoderResolver.ts)
- [`ReferenceTypeDecoder.ts`](../../frooky/agent/src/android/decoders/builtin/ReferenceTypeDecoder.ts)
- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`prepareHook()`)

## Capture

`dispatch()` runs every call of a hooked overload:

1. **Barriers** run first, e.g. the wait at `targetReady`.
2. **Re-entry guard:** a call made by frooky's own code, e.g. while decoding, runs only the original method and the observers.
3. **On enter, per hook** (`enterHook()`): the [inherited-method check](#inherited-methods), then the `in` and `inout` arguments with an `argFilter`, decoded and checked against it, then the stack trace if the hook needs one or has a `callerFilter`, after checking for an [unsafe context](./native.md#unsafe-calls) once per call, then the other `in` and `inout` arguments. The `argFilter` comes before the `callerFilter`, as that one reads the whole Java stack.
4. **The original method runs once**, for all hooks (`overload.method.apply()`). If it throws, every hook that passed its filters records an event with the `exception` and no return value, and the exception is thrown on to the app, which handles it itself, e.g. `Class.forName()` for a class that doesn't exist.
5. **On leave:** the observers, then per hook the return value first, as an `out` argument with `slice: { length: $ret }` needs it, then the `out` and `inout` arguments, the `out` ones checked against their `argFilter`, then the event (`JavaHookEvent`) with the object's identity hash code for an instance method.

**Source:**

- [`javaHookManager.ts`](../../frooky/agent/src/android/hook/javaHookManager.ts) (`dispatch()`, `enterHook()`, `leaveHook()`)

## Stack Traces

A Java hook captures Java frames only, with `javaStackTrace: true`: it runs in a JavaScript function that frida-java-bridge calls, without the CPU context of a native call, so `nativeStackTrace` gives no frames. `AndroidStackTrace.build()` creates a `Throwable`, for which ART walks the managed stack, and keeps a global reference to it. The frames are read when the [event is sent](./README.md#sending-event-batches-to-the-host), on Frida's JS thread, as their text takes several times longer than the walk and the app's thread doesn't have to wait for it. Two cases read them during the call: a [`callerFilter`](#caller-filters) on a stack with a method that frooky doesn't know yet, and more than 2000 unread stacks, as Android limits the global references of an app. The reference of an event that is dropped before it is sent is deleted when the event is garbage collected.

All frames are read at once, as the text of `Log.getStackTraceString()`, e.g. `org.owasp.mastestapp.MastgTest.mastgTest(MastgTest.kt:42)`. Reading them as `StackTraceElement` objects would take several calls from JavaScript into Java for each frame, which is most of the time on a deep stack. Only a shown frame whose text has no file or no line, e.g. `(Native Method)`, is read from its `StackTraceElement`, once per frame text. The `callerFilter` learns the names of methods from the same text.

`detectUnsafeContext()` runs once per call, if a hook needs a stack trace or has a `callerFilter`. Of its [reasons](./native.md#unsafe-calls), these apply to Java hooks:

- `signal-stack`: no stack trace; a `callerFilter` drops the call.
- `linker-busy`: Java frames once the Java stack walker is initialized at `targetReady` (`PlatformStackTrace.prepare()` resolves the methods of `Throwable`, `Log` and `StackTraceElement` then, so later walks don't need to resolve classes while another thread holds the linker's lock). Before that, a `callerFilter` drops the call.
- `before-ready`: Java frames, as the thread of a Java hook runs Java code and is attached to the Java VM.
- `low-stack` isn't checked, as a Java hook has no CPU context to read the stack pointer from.

A Java hook gets no stack check against overflow, as frooky can't prevent the crash: near the end of a thread's stack, e.g. deep in a recursion, ART throws a `StackOverflowError` while frida-java-bridge enters or leaves the hook, before or after frooky's code runs. On an Android 15 x86_64 emulator, a hooked method crashed the app with up to 35KB of stack left, also when the hook only called the original method, and the same call without a hook didn't crash with 11KB left.

See [Java vs. Native Stack Traces](../filters-and-stack-traces.md#stack-traces) for what each kind of hook records.

**Sources:**

- [`androidStackTrace.ts`](../../frooky/agent/src/android/androidStackTrace.ts)
- [`unsafeContext.ts`](../../frooky/agent/src/gum/unsafeContext.ts) (`detectUnsafeContext()`)

## Caching

Besides the [shared caches](./README.md#caching):

| What                                                        | Cached per                           | Where                                |
| ----------------------------------------------------------- | ------------------------------------ | ------------------------------------ |
| Class lookup                                                | class, for all hooks that name it    | `JavaHookManager`                    |
| Class loaders already searched                              | class loader                         | `JavaClassResolver`                  |
| The hooks of an overload, its observers and barriers        | overload (`ArtMethod` handle)        | `JavaHookManager` (`HookedOverload`) |
| `ClassFactory` lookups of `Class.isInstance()` and friends  | class loader                         | `JavaHookManager.prepareFactory()`   |
| Runtime decoder of a Java object                            | runtime class                        | `ReferenceTypeDecoder`               |
| Name of the class of a decoder's last object                | decoder, with a JNI reference to it  | `RuntimeClassName`                   |
| `java.lang.Class` of each interface in the decoder registry | interface                            | `ReferenceTypeDecoder`               |
| Decoders of elements, keys and values                       | runtime class, within one collection | `IterableDecoder`, `MapDecoder`      |
| Getters a `GetterDecoder` calls                             | class and getter prefixes            | `decodeGetterValues()`               |
| Class wrappers and boxed primitive types of `Bundle` values | class                                | `BundleDecoder`                      |
| Methods of `Throwable`, `Log` and `StackTraceElement`       | agent, from `targetReady` on         | `AndroidStackTrace.prepare()`        |
| Frames whose text has no file or no line                    | text of the frame, up to 10,000      | `formatJavaFrames()`                 |
| Names of methods, and whether a `callerFilter` matches them | `ArtMethod`, about 10,000            | `hasMatchingCaller()`                |

**Source:** the files in the `Where` column
