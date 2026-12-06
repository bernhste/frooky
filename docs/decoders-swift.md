# Decoders for Swift Hooks (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect missing or wrong values.

How frooky decodes the parameters and return values of [Swift hooks](./swift-hook-declaration.md). The decoder settings are described in [Decoders](./decoders.md).

A value's type is the one declared in `params`, else the one from the method's demangled symbol, e.g. `Swift.String`. Types of the standard library can be declared without `Swift.`. frooky decodes:

| Type                                                                                             | Decoded as                                                                   |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `String`, `Character`                                                                            | The string, up to `maxItems` bytes. A string bridged from an `NSString` too. |
| `Int`, `Int64`, `UInt`, `UInt64`                                                                 | A decimal string, since a JSON number can't hold every 64-bit value          |
| `Int8`, `Int16`, `Int32`, `UInt8`, `UInt16`, `UInt32`, `Float`, `Double`, `CoreGraphics.CGFloat` | A number                                                                     |
| `Bool`                                                                                           | `true` or `false`                                                            |
| An Objective-C class, e.g. `__C.NSData`, also in an `Optional`                                   | As by the Objective-C decoders; `null` for `nil`                             |
| Any other type                                                                                   | The address of the value, e.g. of a class instance or of a struct's bytes    |

`decoder: string` decodes a value as a `String`. Swift hooks have no other decoders.

frooky skips a method with an argument of a type whose place in the registers it doesn't know yet, e.g. an array or a struct, and hooks one with such a return value without it (see [Limitations](./swift-hook-declaration.md#limitations)).
