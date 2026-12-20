# Objective-C Hook Declaration (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect hooks that don't install, missing or wrong events, and changes to the format below.

An Objective-C hook collection hooks methods of one Objective-C class, or of every class matching a pattern.

How frooky reaches an iOS app (Simulator on macOS, Frida Gadget, or `frida-server`) is covered in [frooky on iOS](./ios.md); how it finds the classes and methods, swizzles or intercepts them and decodes their values is in [Under the Hood: Objective-C Hooks](./under-the-hood/objc.md).

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Instance and Class Methods](#instance-and-class-methods)
- [Class and Selector Wildcards](#class-and-selector-wildcards)
- [Subclasses and Class Clusters](#subclasses-and-class-clusters)
- [Parameters and Return Values](#parameters-and-return-values)
- [Classes That Load Later](#classes-that-load-later)
- [Limitations](#limitations)

<!-- /TOC -->

## Structure

```yaml
objcClass: <class name or pattern>
includeSubclasses: true             # Optional. Also hook the subclasses that implement a method themselves
settings:                           # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method>                        # short form
  - [<method>, { <settings> }]      # short form with settings
  - method: <method>                # long form
    params:                         # Optional. One per argument, without self and _cmd
      - <parameter declaration>
    returns: { <settings> } # Optional
    settings:                       # Optional. Override the collection's settings for this hook
      <settings>
```

A `<method>` is a selector, optionally prefixed with `-` (instance method) or `+` (class method), as in Apple's documentation, e.g. `-setObject:forKey:` or `+URLWithString:`.

frooky reads the parameter and return types from the method's type encoding, so a hook needs no types. `params` names the arguments and sets their decoders, see [Parameters and Return Values](#parameters-and-return-values).

## Basic Usage

```yaml
objcClass: NSUserDefaults
hooks:
  - "-setObject:forKey:"
  - "-objectForKey:"
```

- Quote selectors that end with `:` or start with `-` or `+`: YAML reads them as syntax otherwise.
- Whitespace in the method is ignored, so `- setObject:forKey:` is the same method.
- Events and log messages name a method as `-[NSUserDefaults setObject:forKey:]`.

See [`docs/examples/ios/objc/api_examples.yaml`](./examples/ios/objc/api_examples.yaml).

A Swift class derived from `NSObject` is an Objective-C class too, with its `@objc` methods, also in a stripped app. Without `@objc(Name)`, the binary stores its mangled name (`_TtC` with the lengths and names of its module and class, e.g. `_TtC10MASTestApp12MastgSession`), while the Objective-C runtime resolves both `MASTestApp.MastgSession` and `_TtC10MASTestApp12MastgSession` and reports `MASTestApp.MastgSession` in events. The hook records the calls that go through the Objective-C runtime, e.g. from `NotificationCenter`, a selector or Objective-C code; Swift code calls the method's Swift implementation directly, unless it is `@objc dynamic`. See [`docs/examples/ios/swift/08_stripped_apps/03_objc_methods.yaml`](./examples/ios/swift/08_stripped_apps/03_objc_methods.yaml).

## Instance and Class Methods

- `-sel` hooks the instance method `sel`, `+sel` the class method.
- Without `-` or `+`, frooky hooks both, if the class implements both.

The `methodType` field of an event is `instance` or `class`. Events of instance methods carry a `hashCode` of the receiver (`self`), so events with the same `hashCode` are about the same object.

## Class and Selector Wildcards

A `*` in `objcClass` or in the selector matches any characters, also none:

```yaml
objcClass: NSURLSession*
hooks:
  - "-dataTask*"
```

- A class pattern matches every loaded class of a module (the app, a framework or a dynamic library) whose name matches, and keeps matching classes that load later (see [Classes That Load Later](#classes-that-load-later)). Classes registered at run time (`objc_allocateClassPair`) belong to no module: only their exact name finds them. Enumerating all classes takes a moment in a large app.
- A selector pattern only matches the methods each class implements itself, not inherited ones.
- YAML reads a value that starts with `*` as an alias, so quote it: `"*Session"`.

## Subclasses and Class Clusters

frooky hooks the method of the class itself, so a subclass that implements the method again, overriding it, isn't hooked. A subclass that only inherits the method runs the class's own implementation, so its calls are recorded.

That matters for class clusters such as `NSData`, `NSString`, `NSArray` or `NSURLSession`: the public class is only a facade, and the objects an app uses are private subclasses (e.g. `__NSCFData`) that implement most methods themselves. `includeSubclasses: true` hooks these subclasses too:

```yaml
objcClass: NSData
includeSubclasses: true
hooks:
  - "-writeToFile:atomically:"
```

- frooky hooks every loaded subclass that implements the method itself, also subclasses registered at run time, and keeps hooking subclasses that load later.
- An event names the class whose implementation ran, e.g. `__NSCFData`.
- Without `includeSubclasses`, frooky warns when loaded subclasses implement a hooked method themselves.
- A class with many subclasses gets as many hooks: use it for class clusters, not for e.g. `NSObject`.

## Parameters and Return Values

Without `params`, every argument is decoded by its type from the method's type encoding, e.g. `NSString *`, `BOOL` or `NSError **`. Declare `params` to name the arguments, set their decoders or filter calls by their values. There must be one per argument of the method, without the implicit `self` and `_cmd`; otherwise frooky skips the method with a warning.

```yaml
objcClass: NSString
hooks:
  - method: "-writeToFile:atomically:encoding:error:"
    params:
      - [NSString *, path]
      - [BOOL, useAuxiliaryFile]
      - [NSStringEncoding, enc]
      - [NSError **, error, { direction: out }]
```

- The declared type is the one the value is decoded as. Use the method's types.
- Where an argument is passed, in a floating-point or a general-purpose register, always comes from the method's type encoding, and so does how frooky calls a swizzled method. If a declared type would be passed in the other kind of register, e.g. `int` for a `double`, frooky warns and decodes the bits of the real register as the declared type, which gives a wrong value but doesn't change the app's call.
- C types (`int`, `BOOL`, `NSInteger`, `CGFloat`, `char *`, ...) are decoded like native values, so `slice` and the native decoders work as in [Native Hook Declaration](./native-hook-declaration.md).
- Objects are decoded by their runtime class, see [Decoders for Objective-C Hooks](./decoders-objc.md).
- `returns` only takes how the return value is decoded, e.g. `{ decoder: string }`. A method returning `void` has no `returnValue`.

The parameter declaration is described in [Parameter Declaration](./parameter-declaration.md).

## Classes That Load Later

iOS has no point like Android's "app ready" at which frooky looks up classes again. A class that isn't loaded when the hook file is loaded makes its hooks `waiting`; frooky looks it up again whenever the app loads a module (a framework or dynamic library) and hooks it then. A class registered at run time without a module load is not found until the next one. See [Timing](./under-the-hood/objc.md#timing) in Under the Hood.

## Limitations

- frooky hooks the methods a class implements itself, not the ones it inherits. For the subclasses that implement a method again, e.g. those of class clusters, see [Subclasses and Class Clusters](#subclasses-and-class-clusters).
- frooky hooks a method's implementation (IMP), its code. Methods that share one implementation, e.g. because the linker of a release build folds methods of the same machine code into one, are all recorded by its hook, as calls of the hooked method. frooky warns about the methods of the same class that share a hooked implementation.
- A union, a bit field, a vector or a C++ class passed or returned by value isn't decoded, nor are the arguments after it, e.g. `[id not decoded]`. Structs such as `CGRect` are, see [Structs](./decoders-objc.md#structs).
- Variadic methods (e.g. `+stringWithFormat:`) only have their fixed arguments decoded.
- `javaStackTrace` and `installEarly` have no effect; `nativeStackTrace` names Objective-C frames by their symbols, e.g. `-[NSURLSession dataTaskWithRequest:]`.
- `callerFilter` matches the direct caller's module.
- On an iPhone without a jailbreak, Apple's methods that take or return a union, a bit field, a vector or a C++ class by value, or get a small struct on the stack, can't be hooked, and `callerFilter` is slower; see [Limits Without a Jailbreak](./ios.md#limits-without-a-jailbreak).
