# Decoders for Swift Hooks (iOS, Beta)

> [!WARNING]
> iOS support is in **beta** and not yet fully tested: expect missing or wrong values.

How frooky decodes the parameters and return values of [Swift hooks](./swift-hook-declaration.md). The decoder settings are described in [Decoders](./decoders.md).

A value's type is the one declared in `params`, else the one from the method's demangled symbol, e.g. `Swift.String`. Types of the standard library can be declared without `Swift.`. frooky lays a value out by its type's metadata in the Swift runtime and decodes:

| Type                                                                                             | Decoded as                                                                                                      |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `String`, `Character`                                                                            | The string, up to `maxItems` bytes. A string bridged from an `NSString` too.                                    |
| `Int`, `Int64`, `UInt`, `UInt64`                                                                 | A decimal string, since a JSON number can't hold every 64-bit value                                             |
| `Int8`, `Int16`, `Int32`, `UInt8`, `UInt16`, `UInt32`, `Float`, `Double`, `CoreGraphics.CGFloat` | A number                                                                                                        |
| `Bool`                                                                                           | `true` or `false`                                                                                               |
| An Objective-C class, e.g. `__C.NSData`                                                          | As by the Objective-C decoders                                                                                  |
| A struct                                                                                         | An object of its fields by name, e.g. `{"ratio": 0.5, "count": "8"}`                                            |
| A tuple                                                                                          | An array of its elements; an object if every element has a label                                                |
| An enum                                                                                          | The name of its case, e.g. `"north"`; with a payload an object, e.g. `{"ratio": 1.5}`                           |
| An `Optional`                                                                                    | `null` for `nil`, else the value                                                                                |
| An `Array`                                                                                       | An array of its elements, up to `maxItems`; one bridged from an `NSArray` as by the Objective-C decoders        |
| `Foundation.Data`                                                                                | Its bytes as hex                                                                                                |
| `Foundation.Date`                                                                                | ISO 8601, e.g. `"2026-12-06T10:00:00.000Z"`                                                                     |
| `Foundation.URL` and other Apple structs that bridge to an Objective-C class                     | As the Objective-C object they bridge to, e.g. a URL as its absolute string                                     |
| An option set or enum imported from C, e.g. `__C.NSDataWritingOptions`                           | Its raw value, a 64-bit one as a decimal string                                                                 |
| Any other type                                                                                   | The address of the value, e.g. of a class instance, the storage of a `Set` or `Dictionary`, or a closure's code |

Nested values count against `maxDepth`. `decoder: string` decodes a value as a `String`. Swift hooks have no other decoders.

frooky skips a method with an argument of a type whose layout it doesn't know, e.g. a generic parameter, and hooks one with such a return value without it (see [Limitations](./swift-hook-declaration.md#limitations)).
