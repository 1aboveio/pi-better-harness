import { registerHooks } from "node:module";

const packages = new URL("../../../", import.meta.url).href;

// Source fixtures use Node's synchronous loader. Honor workspace imports that
// name emitted .js paths when only their TypeScript sources are present.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !context.parentURL?.startsWith(packages) ||
          !/^\.{1,2}\/.+\.js$/.test(specifier) || !new URL(specifier, context.parentURL).href.startsWith(packages)) throw error;
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
  },
});
