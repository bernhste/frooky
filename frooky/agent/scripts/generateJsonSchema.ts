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

// Collapse nested `anyOf` unions of string literals/enums (e.g. `NativeDecoderName`) into a single `enum`.
function collectStringEnumValues(node: JsonSchemaNode, out: Set<string>): boolean {
  if (node.type === "string" && node.const !== undefined) {
    out.add(node.const);
    return true;
  }
  if (node.type === "string" && node.enum !== undefined) {
    node.enum.forEach((value) => out.add(value));
    return true;
  }
  if (node.anyOf && !node.properties && node.items === undefined) {
    return node.anyOf.every((branch) => collectStringEnumValues(branch, out));
  }
  return false;
}

function flattenStringEnums(node: JsonSchemaNode | undefined) {
  if (!node || typeof node !== "object") return;
  if (node.anyOf) {
    const names = new Set<string>();
    if (collectStringEnumValues(node, names)) {
      const description = node.description;
      delete node.anyOf;
      delete node.description;
      node.type = "string";
      node.enum = [...names];
      if (description) node.description = description;
      return;
    }
  }
  Object.values(node.properties ?? {}).forEach(flattenStringEnums);
  if (Array.isArray(node.items)) node.items.forEach(flattenStringEnums);
  else flattenStringEnums(node.items);
  node.anyOf?.forEach(flattenStringEnums);
}

flattenStringEnums(jsonSchema);

// Flatten nested union variants (e.g. InputSwiftHookCollection) into top-level anyOf entries.
jsonSchema.properties.hookCollections.items.anyOf = jsonSchema.properties.hookCollections.items.anyOf.flatMap((variant) =>
  variant.anyOf && !variant.properties ? variant.anyOf : [variant],
);

// Reject unknown properties while leaving open maps (e.g. the constants of `decoder: { constant: ... }`, which have no `properties`) intact.
function rejectUnknownProperties(node: JsonSchemaNode | undefined) {
  if (!node || typeof node !== "object") return;
  if (node.properties) node.additionalProperties = false;
  Object.values(node.properties ?? {}).forEach(rejectUnknownProperties);
  if (Array.isArray(node.items)) node.items.forEach(rejectUnknownProperties);
  else rejectUnknownProperties(node.items);
  node.anyOf?.forEach(rejectUnknownProperties);
}
rejectUnknownProperties(jsonSchema);
// Metadata is informational and may contain arbitrary user fields.
delete (jsonSchema.properties as Record<string, JsonSchemaNode>).metadata.additionalProperties;

const formatted = JSON.stringify(jsonSchema, null, 2) + "\n";
for (const outPath of [docsOutPath, packageOutPath]) {
  writeFileSync(outPath, formatted);
  console.log(`Wrote JSON schema to ${outPath}`);
}
