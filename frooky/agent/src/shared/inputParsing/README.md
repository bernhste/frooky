# YAML Parsing

The types in this folder are used for the public YAML files. They extend certain types which make it easier to write short hook files, but are cumbersome to parse internally.

**Example 1**: Method names

In the YAML file we can use the following different ways to declare a method:

```yaml
hookCollections:
  - javaClass: android.security.AttestedKeyPair
    hooks:
      - $init
      - getKeyPair

  - javaClass: android.security.AttestedKeyPair
    hooks:
      - method: $init
      - method: getKeyPair
```

**Example 2**: Parameters

```yaml
- module: libssl.so
  hooks:
    - symbol: EVP_EncryptInit_ex
      returns: int
      params:
        - "EVP_CIPHER_CTX *"
        - ["const EVP_CIPHER *", type]
        - { type: "ENGINE *", name: "impl" }
```

These are all valid ways which give the user flexibility. But internally it introduces complexity when working with the different types.

We therefore only use normalized objects internally: `JavaHookDeclaration`, `ObjcHookDeclaration`, `SwiftHookDeclaration` and `NativeHookDeclaration` in [`../hook/hookDeclaration.ts`](../hook/hookDeclaration.ts), with `Param` and `RetType` objects and complete settings (e.g. `{ type: "ENGINE *", name: "impl", direction: "in", settings: { maxDepth: 10, maxItems: 100 } }`).

The types in this folder describe the YAML only. They don't reuse the normalized types, which require fields that hook files leave out.

## JSON Schema

`npm run build:jsonSchema` generates `docs/schema/frooky-config.schema.json` (used by editors for autocompletion) and `frooky/frooky-config.schema.json` (used by the Python host to validate hook files before connecting to the device) directly from these TypeScript types.
