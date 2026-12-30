// Bundles the scenarios with the app's Metro config and Babel transforms, replacing only the
// native modules, so the measured JavaScript is what a production build runs.
const { realpathSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

const appRoot = path.resolve(__dirname, "..");
const native = (file) => path.join(__dirname, "native", file);
// Metro and the Babel runtime are Expo's dependencies, so resolve them from its packages.
const expoRequire = createRequire(realpathSync(require.resolve("expo/package.json")));
const babelRequire = createRequire(
  realpathSync(expoRequire.resolve("babel-preset-expo/package.json")),
);
const Metro = require(expoRequire.resolve("metro"));

const REAL_REACT_NATIVE = "react-native/Libraries/Renderer/implementations/ReactFabric-prod";
const nativePackages =
  /^(expo($|[-/])|@expo\/ui|react-native-(safe-area-context|screens|svg|webview)|@react-native-async-storage\/)/;

async function build(output) {
  process.chdir(appRoot);
  const config = require("../metro.config.js");
  const reactNative = path.dirname(require.resolve("react-native/package.json"));
  await Metro.runBuild(
    {
      ...config,
      maxWorkers: 3,
      reporter: { update() {} },
      serializer: {
        ...config.serializer,
        customSerializer: undefined,
        getModulesRunBeforeMainModule: () => [],
        getPolyfills: () => [],
      },
      resolver: {
        ...config.resolver,
        resolveRequest(context, name, platform) {
          const source = (filePath) => ({ type: "sourceFile", filePath });
          if (name === "react-native") return source(native("reactNative.tsx"));
          if (name === "react-native/react-private-interface")
            return source(native("reactPrivateInterface.ts"));
          if (name === "react-native/setup-env") return { type: "empty" };
          if (name === REAL_REACT_NATIVE)
            return source(
              path.join(reactNative, "Libraries/Renderer/implementations/ReactFabric-prod.js"),
            );
          if (name.startsWith("@react-native/virtualized-lists/")) {
            const lists = require.resolve("@react-native/virtualized-lists/package.json", {
              paths: [realpathSync(reactNative)],
            });
            return source(
              path.join(path.dirname(lists), `${name.split("/").slice(2).join("/")}.js`),
            );
          }
          if (name.startsWith("@babel/runtime/")) return source(babelRequire.resolve(name));
          if (nativePackages.test(name) && !name.includes("async-require"))
            return source(native("expo.tsx"));
          return context.resolveRequest(context, name, platform);
        },
      },
    },
    {
      entry: path.join(__dirname, "scenarios.tsx"),
      out: output,
      platform: "ios",
      dev: false,
      minify: false,
      output: {
        // The same transform settings `expo export` passes for a Hermes production build.
        build: (server, options) =>
          server.build({
            ...options,
            runModule: true,
            unstable_transformProfile: "hermes-stable",
            customTransformOptions: { __proto__: null, engine: "hermes", bytecode: "1" },
          }),
        save: async ({ code }) => writeFileSync(output, code),
      },
    },
  );
}

module.exports = { build };
if (require.main === module)
  build(path.resolve(process.argv[2])).catch((error) => {
    console.error(error);
    process.exit(1);
  });
