# Decoders for Objective-C Hooks (iOS)

How frooky decodes the parameters and return values of [Objective-C hooks](./objc-hook-declaration.md). The decoder settings are described in [Decoders](./decoders.md).

<!-- TOC -->

- [How frooky Picks a Decoder](#how-frooky-picks-a-decoder)
- [Objects](#objects)
- [Decoders for Objects](#decoders-for-objects)
- [Structs](#structs)

<!-- /TOC -->

## How frooky Picks a Decoder

A value's type is the one declared in `params`, else the one from the method's type encoding, e.g. `NSString *`, `id`, `BOOL` or `NSError **`. frooky decodes:

1. **C values**, such as `int`, `BOOL`, `NSInteger`, `CGFloat`, `const char *` or a pointer to a struct, like a [native value](./decoders-native.md) of that C type. Every native decoder and setting works for them, e.g. `slice` or `decoder: constant`. Foundation's names are read as their C types, e.g. `NSInteger` as `long`, `NSUInteger` as `unsigned long`, `CGFloat` as `double` and `BOOL` as `bool`.
2. **Objects** by their runtime class, see [Objects](#objects). `decoder:` takes `string`, `hex`, `base64` or `hashCode` for an object, see [Decoders for Objects](#decoders-for-objects).
3. **`NSError **` and other pointers to objects** as the object they point to, e.g. the error of an `out` parameter. A NULL pointer is `null`.
4. **Selectors** (`SEL`) as their name, e.g. `setObject:forKey:`, and **classes** (`Class`) as their name.
5. **Blocks** as their address.
6. **Structs passed or returned by value**, such as `CGRect`, as their fields, see [Structs](#structs).

Return values are decoded when the method returns. A `float` or `double` return value is read from the floating point register.

## Objects

The declared type of an object says little (`id`, or `NSArray *` for any array), so frooky decodes an object by its class:

| Class                              | Decoded as                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `NSString`                         | The string, up to `maxLength` characters                                                                                               |
| `NSData`                           | Printable UTF-8 text, else hex ([`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded)), up to `maxLength` bytes |
| `NSNumber`                         | A number, or `true`/`false` for a boolean; an integer beyond 2^53 as a decimal string                                                  |
| `NSDecimalNumber`                  | Its decimal string, with every digit, e.g. `"3.141592653589793238462643383"`                                                           |
| `NSArray`, `NSOrderedSet`, `NSSet` | A list of the decoded elements, up to `maxItems` and `maxDepth` deep                                                                   |
| `NSDictionary`                     | An object of the decoded values, keyed by each key's `-description`                                                                    |
| `NSURL`                            | Its absolute string                                                                                                                    |
| `NSNull`                           | `null`                                                                                                                                 |
| Any other class                    | Its `-description`, up to `maxLength` characters                                                                                       |

- A subclass is decoded like its public class, e.g. `__NSCFString` like `NSString`, and `type` names the public class.
- A value declared as `id` or `instancetype` keeps its class: `{ "type": "NSString", "value": "abc" }` inside the value, as for a Java `Object`.
- `nil` is `null`.

## Decoders for Objects

| Decoder    | Decodes an object as                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `string`   | The bytes of an `NSData` as UTF-8 text (or ASCII with `.`), or any other object's `-description`                                |
| `hex`      | The bytes of an `NSData`, or the UTF-8 bytes of another object's `-description`, as hex                                         |
| `base64`   | The base64 text of an `NSString` or the bytes of an `NSData`, decoded as in [`base64`](./decoders.md#base64-decode-base64-text) |
| `hashCode` | Its class, with the `hashCode` of the events about it, see [`hashCode`](./decoders.md#hashcode-follow-an-object)                |

`constant` and `bitmask` decode integers only, so they work on C values such as `NSInteger` but not on objects. A parameter declared as an enum of Apple's, e.g. `[LAPolicy, policy]`, is shown by name without a decoder, see [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

## Structs

A struct passed or returned by value is decoded field by field:

```json
{ "type": "struct CGRect", "value": { "origin": { "x": 1, "y": 2 }, "size": { "width": 3, "height": 4 } } }
{ "type": "struct _NSRange", "value": { "location": "7", "length": "5" } }
```

- A method's type encoding has the types of the fields, but not their names. frooky knows the names of `NSRange`, `CGPoint`, `CGSize`, `CGRect`, `CGVector`, `CGAffineTransform`, `CATransform3D`, `UIEdgeInsets`, `NSDirectionalEdgeInsets`, `UIOffset` and `CLLocationCoordinate2D`. Any other struct is a list of its values in their order, e.g. `[1, 2.5]`.
- 64-bit integers are decimal strings, as for every other C value.
- Unions, bit fields, vectors and C++ classes by value aren't decoded: they are output as e.g. `[union Value not decoded]`, and so are the arguments after them, as frooky can't tell which registers they took.
