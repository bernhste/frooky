import { writeFileSync } from "fs";
import path, { dirname } from "path";
import { createGenerator } from "ts-json-schema-generator";
import { fileURLToPath } from "url";

const rootDir = dirname(fileURLToPath(import.meta.url));
const agentDir = path.join(rootDir, "..");
const docsOutPath = path.join(agentDir, "..", "..", "docs", "schema", "frooky-config.schema.json");
const packageOutPath = path.join(agentDir, "..", "frooky-config.schema.json");

type JsonSchemaNode = {
  type?: string;
  const?: string;
  enum?: string[];
  description?: string;
  definitions?: Record<string, JsonSchemaNode>;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode | JsonSchemaNode[];
  anyOf?: JsonSchemaNode[];
  required?: string[];
  additionalProperties?: boolean | JsonSchemaNode;
};

const generator = createGenerator({
  path: path.join(agentDir, "src", "shared", "frookyConfig.ts"),
  tsconfig: path.join(agentDir, "tsconfig.json"),
  expose: "none",
  topRef: false,
  jsDoc: "extended",
  skipTypeCheck: true,
});

const jsonSchema = generator.createSchema("InputFrookyConfig") as unknown as JsonSchemaNode & {
  properties: { hookCollections: { items: { anyOf: JsonSchemaNode[] } } };
};
delete jsonSchema.definitions;

// `decoder` is a DecoderName, the union of the decoder names of every hook kind. Each hook collection only accepts the
// decoders of its kind, so the schema offers the Java names below `javaClass`, the Objective-C names below `objcClass`,
// the Swift names below `swiftClass`, `swiftStruct` and `swiftEnum` and the native names below `module`, and all of
// them in the top-level settings.
function decoderNames(typeName: string): string[] {
  const names = new Set<string>();
  const collect = (node: JsonSchemaNode) => {
    if (node.const !== undefined) names.add(node.const);
    node.enum?.forEach((name) => names.add(name));
    node.anyOf?.forEach(collect);
  };
  collect(generator.createSchema(typeName) as unknown as JsonSchemaNode);
  return [...names];
}

function setDecoderNames(node: JsonSchemaNode | undefined, names: string[]) {
  if (!node || typeof node !== "object") return;
  if (node.properties?.decoder) {
    const description = node.properties.decoder.description;
    node.properties.decoder = { type: "string", enum: names, ...(description ? { description } : {}) };
  }
  Object.values(node.properties ?? {}).forEach((propertySchema) => setDecoderNames(propertySchema, names));
  if (Array.isArray(node.items)) node.items.forEach((item) => setDecoderNames(item, names));
  else setDecoderNames(node.items, names);
  node.anyOf?.forEach((variant) => setDecoderNames(variant, names));
}

// `decoderOptions.class` and `decoderOptions.fields` read constants from a Java class, so native hooks don't offer them
function removeJavaConfigOptions(node: JsonSchemaNode | undefined) {
  if (!node || typeof node !== "object") return;
  const configOptions = node.properties?.decoderOptions?.properties;
  if (configOptions) {
    delete configOptions.class;
    delete configOptions.fields;
  }
  Object.values(node.properties ?? {}).forEach(removeJavaConfigOptions);
  if (Array.isArray(node.items)) node.items.forEach(removeJavaConfigOptions);
  else removeJavaConfigOptions(node.items);
  node.anyOf?.forEach(removeJavaConfigOptions);
}

// `errno` is only set once the call returns, so native `params` don't offer `decoder: errno`
function removeErrnoFromParams(node: JsonSchemaNode | undefined, inParams = false) {
  if (!node || typeof node !== "object") return;
  if (inParams && node.properties?.decoder?.enum) {
    node.properties.decoder.enum = node.properties.decoder.enum.filter((name) => name !== "errno");
  }
  Object.entries(node.properties ?? {}).forEach(([key, propertySchema]) => removeErrnoFromParams(propertySchema, inParams || key === "params"));
  if (Array.isArray(node.items)) node.items.forEach((item) => removeErrnoFromParams(item, inParams));
  else removeErrnoFromParams(node.items, inParams);
  node.anyOf?.forEach((variant) => removeErrnoFromParams(variant, inParams));
}

const javaDecoderNames = decoderNames("JavaDecoderName");
const nativeDecoderNames = decoderNames("NativeDecoderName");
const objcDecoderNames = decoderNames("ObjcDecoderName");
const swiftDecoderNames = decoderNames("SwiftDecoderName");
setDecoderNames(jsonSchema, [...new Set([...javaDecoderNames, ...nativeDecoderNames, ...objcDecoderNames, ...swiftDecoderNames])]);

// The decoder names of a hook collection, by the field that names what it hooks. Values of C types in Objective-C
// hooks take the native decoders too.
function collectionDecoderNames(variant: JsonSchemaNode): string[] {
  const properties = variant.properties ?? {};
  if (properties.javaClass) return javaDecoderNames;
  if (properties.objcClass) return [...new Set([...objcDecoderNames, ...nativeDecoderNames])];
  if (properties.swiftClass || properties.swiftStruct || properties.swiftEnum) return swiftDecoderNames;
  return nativeDecoderNames;
}

// a union of collections, e.g. InputSwiftHookCollection, is one variant of its own: its members become variants
const hookCollectionVariants = jsonSchema.properties.hookCollections.items.anyOf.flatMap((variant) =>
  variant.anyOf && !variant.properties ? variant.anyOf : [variant],
);
jsonSchema.properties.hookCollections.items.anyOf = hookCollectionVariants;
hookCollectionVariants.forEach((variant, i) => {
  // a copy, as the variants may share nodes with the top-level settings
  const copy = structuredClone(variant);
  setDecoderNames(copy, collectionDecoderNames(copy));
  if (!copy.properties?.javaClass) {
    removeJavaConfigOptions(copy);
    removeErrnoFromParams(copy);
  }
  hookCollectionVariants[i] = copy;
});

// Reject properties frooky doesn't know, so editors and the host flag e.g. a misspelled `returs`.
// Maps such as `decoderOptions.constants` have no `properties` and keep their own `additionalProperties`.
function rejectUnknownProperties(node: JsonSchemaNode | undefined) {
  if (!node || typeof node !== "object") return;
  if (node.properties) node.additionalProperties = false;
  Object.values(node.properties ?? {}).forEach(rejectUnknownProperties);
  if (Array.isArray(node.items)) node.items.forEach(rejectUnknownProperties);
  else rejectUnknownProperties(node.items);
  node.anyOf?.forEach(rejectUnknownProperties);
}
rejectUnknownProperties(jsonSchema);
// metadata is informational and may contain fields of the user's own
delete (jsonSchema.properties as Record<string, JsonSchemaNode>).metadata.additionalProperties;

const formatted = JSON.stringify(jsonSchema, null, 2) + "\n";
for (const outPath of [docsOutPath, packageOutPath]) {
  writeFileSync(outPath, formatted);
  console.log(`Wrote JSON schema to ${outPath}`);
}
