# Documentation

Start with the [README](../README.md) and the [examples](./examples/README.md).

<!-- TOC -->

- [General](#general)
- [Platforms](#platforms)
- [Languages](#languages)
- [Background](#background)

<!-- /TOC -->

## General

What applies to every platform and language.

| Page                                                      | Content                                                |
| --------------------------------------------------------- | ------------------------------------------------------ |
| [frooky for Frida Users](./frida-users.md)                | Frida's calls and their hook-file equivalents          |
| [Hook Files](./hook-files.md)                             | Structure, parameters, return values, settings         |
| [Skill for AI agents](../skills/README.md)                | Rules for good hook files, and a skill for AI agents   |
| [Decoders](./decoders.md)                                 | Decoder settings, and the decoders of all languages    |
| [Set Values](./set-values.md)                             | `set`: give the app another value                      |
| [Filters and Stack Traces](./filters-and-stack-traces.md) | `argFilter`, `callerFilter`, stack traces              |
| [Startup and Stability](./startup-and-stability.md)       | Early hooking, performance, blocked functions, crashes |
| [Performance](./performance.md)                           | How long hooks take, and tips for optimal performance  |
| [Command Line](./cli.md)                                  | Options, keys, watch mode, custom scripts              |
| [Output Format](./output.md)                              | The fields of the events, and the output formats       |
| [Security](./security.md)                                 | What frooky trusts, and what it doesn't                |

## Platforms

| Platform    | Setup and limits                  | Examples                                   |
| ----------- | --------------------------------- | ------------------------------------------ |
| **Android** | [frooky on Android](./android.md) | [`examples/android/`](./examples/android/) |
| **iOS**     | [frooky on iOS](./ios.md)         | [`examples/ios/`](./examples/ios/)         |

## Languages

| Language             | Platforms    | Hooks                                                                                 | Decoders                                   | Internals                                                                      |
| -------------------- | ------------ | ------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| **Java / Kotlin**    | Android      | [Java hooks](./java-hook-declaration.md)                                              | [Java decoders](./decoders-java.md)        | [Java hooks](./under-the-hood/java.md)                                         |
| **Native (C / C++)** | Android, iOS | [Native hooks](./native-hook-declaration.md), [known functions](./known-functions.md) | [Native decoders](./decoders-native.md)    | [Native hooks](./under-the-hood/native.md)                                     |
| **Objective-C**      | iOS          | [Objective-C hooks](./objc-hook-declaration.md)                                       | [Objective-C decoders](./decoders-objc.md) | [Objective-C hooks](./under-the-hood/objc.md)                                  |
| **Swift (preview)**  | iOS          | [Swift hooks](./swift-hook-declaration.md)                                            | [Swift decoders](./decoders-swift.md)      | [Swift hooks](./under-the-hood/swift.md), [calling convention](./swift-abi.md) |

## Background

| Page                                         | Content                                                     |
| -------------------------------------------- | ----------------------------------------------------------- |
| [Design Goals](./design-goals.md)            | Use cases, goals and non-goals, and how frooky pursues them |
| [Under the Hood](./under-the-hood/README.md) | How frooky works internally                                 |
| [Development](./develop.md)                  | Building, testing and releasing frooky                      |
