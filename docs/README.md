# Documentation

Start with the [README](../README.md) and the [examples](./examples/README.md).

## By Task

| Task                                                          | Page                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Write my first hook file                                      | [Hook Files](./hook-files.md), [Examples](./examples/README.md)                       |
| Hook one overload, an inherited method or many classes        | [Java Hook Declaration](./java-hook-declaration.md)                                   |
| Hook a C function, by its name or its offset                  | [Native Hook Declaration](./native-hook-declaration.md)                               |
| Read a buffer that a function fills                           | [`direction` and `slice`](./decoders.md#direction-declare-the-time-of-decoding)       |
| See the names of flags and constants instead of numbers       | [`constant` and `bitmask`](./decoders.md#constant-and-bitmask-decode-named-constants) |
| Only record calls from the app's code, or with certain values | [Filters](./filters-and-stack-traces.md)                                              |
| Know where a call comes from                                  | [Stack Traces](./filters-and-stack-traces.md#stack-traces)                            |
| Record what an app does while it starts                       | [Early Hooking](./startup-and-stability.md#early-hooking)                             |
| Find out why the app is slow, crashes or ends itself          | [Startup and Stability](./startup-and-stability.md)                                   |
| Change hooks while the app runs                               | [Watch Mode](./cli.md#watch-mode)                                                     |
| Load my own Frida script                                      | [Custom Scripts](./cli.md#custom-scripts)                                             |
| Process the events in another tool                            | [Output Format](./output.md)                                                          |
| Use frooky on an iPhone or in the Simulator                   | [frooky on iOS](./ios.md)                                                             |

## Reference

| Topic            | Pages                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook files       | [Hook Files](./hook-files.md): structure, parameters, return values and [all settings](./hook-files.md#all-settings)                                                                                            |
| Hook declaration | [Java](./java-hook-declaration.md), [native](./native-hook-declaration.md) ([known functions](./known-functions.md)), [Objective-C](./objc-hook-declaration.md), [Swift](./swift-hook-declaration.md) (preview) |
| Decoders         | [Settings and shared decoders](./decoders.md), [Java](./decoders-java.md), [native](./decoders-native.md), [Objective-C](./decoders-objc.md), [Swift](./decoders-swift.md) (preview)                            |
| Capturing        | [Filters and Stack Traces](./filters-and-stack-traces.md), [Startup and Stability](./startup-and-stability.md)                                                                                                  |
| Running frooky   | [Command Line](./cli.md), [Output Format](./output.md), [frooky on iOS](./ios.md), [Security](./security.md)                                                                                                    |

## Background

| Page                                         | Content                                                        |
| -------------------------------------------- | -------------------------------------------------------------- |
| [Design Goals](./design-goals.md)            | Goals and non-goals, and how frooky pursues them               |
| [Under the Hood](./under-the-hood/README.md) | How frooky works internally                                    |
| [Swift Calling Convention](./swift-abi.md)   | How frooky finds the values of a Swift call, with measurements |
| [Development](./develop.md)                  | Building, testing and releasing frooky                         |
