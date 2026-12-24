import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { KingsCodeProjectFile, KINGSCODE_PROJECT_FILE_SCHEMA_URL } from "@kingscode/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const KingsCodeProjectFileFromJson = fromLenientJson(KingsCodeProjectFile);

const decodeKingsCodeProjectFile = Schema.decodeExit(KingsCodeProjectFileFromJson);

export function parseKingsCodeProjectFile(contents: string): KingsCodeProjectFile | null {
  const decoded = decodeKingsCodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildKingsCodeProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(KingsCodeProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: KINGSCODE_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
