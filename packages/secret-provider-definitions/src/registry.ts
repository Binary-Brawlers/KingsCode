import { makeSecretProviderDefinitionRegistry } from "@kingscode/secret-provider-core/shared/definition";
import * as OnePassword from "@kingscode/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
