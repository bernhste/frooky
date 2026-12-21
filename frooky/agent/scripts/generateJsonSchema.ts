import { existsSync, readFileSync, writeFileSync } from "fs";
import path, { dirname } from "path";
import { createGenerator } from "ts-json-schema-generator";
import { fileURLToPath } from "url";

const rootDir = dirname(fileURLToPath(import.meta.url));
const agentDir = path.join(rootDir, "..");
const docsOutPath = path.join(agentDir, "..", "..", "docs", "schema", "frooky-config.schema.json");
const packageOutPath = path.join(agentDir, "..", "frooky-config.schema.json");

type JsonSchemaNode = {
  $ref?: string;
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
  expose: "all",
  topRef: false,
  jsDoc: "extended",
  skipTypeCheck: true,
});

type ConfigSchema = JsonSchemaNode & {
  definitions: Record<string, JsonSchemaNode>;
  properties: { hookCollections: { items: { anyOf: JsonSchemaNode[] } } };
};

const REF_PREFIX = "#/definitions/";

// Editors show the names in completions, where those of generic types would be percent-encoded, e.g. `NotCondition%3CArgFilterCondition%3E`.
function withPlainNames(schema: ConfigSchema): ConfigSchema {
  const plainName = (name: string) => name.replace(/\W+/g, "_").replace(/_$/, "");
  const definitions = Object.fromEntries(Object.entries(schema.definitions).map(([name, node]) => [plainName(name), node]));
  if (Object.keys(definitions).length !== Object.keys(schema.definitions).length) throw new Error("Two definitions have the same plain name");
  return JSON.parse(JSON.stringify({ ...schema, definitions }), (key, value) =>
    key === "$ref" ? REF_PREFIX + plainName(decodeURIComponent(value.slice(REF_PREFIX.length))) : value,
  );
}

const jsonSchema = withPlainNames(generator.createSchema("InputFrookyConfig") as unknown as ConfigSchema);
const { definitions } = jsonSchema;

function resolveRef(node: JsonSchemaNode): JsonSchemaNode {
  return node.$ref === undefined ? node : resolveRef(definitions[node.$ref.slice(REF_PREFIX.length)]);
}

// Draft 7 ignores the keywords next to a `$ref`, so a definition that adds a constraint to another one needs a copy of it.
const ANNOTATIONS = ["$ref", "description"];

function inlineConstrainedRefs(node: JsonSchemaNode) {
  if (node.$ref === undefined || Object.keys(node).every((keyword) => ANNOTATIONS.includes(keyword))) return;
  const { $ref, ...constraints } = node;
  delete node.$ref;
  Object.assign(node, resolveRef({ $ref }), constraints);
}

// Collapse nested `anyOf` unions of string literals/enums (e.g. `NativeDecoderName`) into a single `enum`.
function collectStringEnumValues(reference: JsonSchemaNode, out: Set<string>): boolean {
  const node = resolveRef(reference);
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

function flattenStringEnums(node: JsonSchemaNode) {
  const names = new Set<string>();
  if (!node.anyOf || !collectStringEnumValues(node, names)) return;
  const { description } = node;
  delete node.anyOf;
  delete node.description;
  Object.assign(node, { type: "string", enum: [...names] }, description && { description });
}

// Flatten nested union variants (e.g. InputSwiftHookCollection) into top-level anyOf entries.
jsonSchema.properties.hookCollections.items.anyOf = jsonSchema.properties.hookCollections.items.anyOf.flatMap((variant) => {
  const { anyOf, properties } = resolveRef(variant);
  return anyOf && !properties ? anyOf : [variant];
});

// Reject unknown properties while leaving open maps (e.g. the constants of `decoder: { constant: ... }`, which have no `properties`) intact.
function rejectUnknownProperties(node: JsonSchemaNode) {
  if (node.properties) node.additionalProperties = false;
}

function childrenOf({ properties, items, anyOf }: JsonSchemaNode): JsonSchemaNode[] {
  return [...Object.values(properties ?? {}), ...[items ?? []].flat(), ...(anyOf ?? [])];
}

function visitNodes(node: JsonSchemaNode, visit: (node: JsonSchemaNode) => void) {
  visit(node);
  childrenOf(node).forEach((child) => visitNodes(child, visit));
}

for (const visit of [inlineConstrainedRefs, flattenStringEnums, rejectUnknownProperties]) {
  [jsonSchema, ...Object.values(definitions)].forEach((root) => visitNodes(root, visit));
}
// Metadata is informational and may contain arbitrary user fields.
delete definitions.FrookyMetadata.additionalProperties;

const formatted = JSON.stringify(jsonSchema, null, 2) + "\n";
const outPaths = [docsOutPath, packageOutPath];
if (process.argv.includes("--check")) {
  const outdated = outPaths.filter((outPath) => !existsSync(outPath) || readFileSync(outPath, "utf8") !== formatted);
  outdated.forEach((outPath) => console.error(`Out of date: ${outPath}`));
  if (outdated.length > 0) console.error("Run `npm run build:jsonSchema` in frooky/agent and commit the result.");
  process.exit(outdated.length > 0 ? 1 : 0);
}
for (const outPath of outPaths) {
  writeFileSync(outPath, formatted);
  console.log(`Wrote JSON schema to ${outPath}`);
}
