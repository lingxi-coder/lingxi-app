// Only build targets can opt into the complete tool set. Never consult a URL,
// a saved preference or an account attribute. Node's isolated test workers
// use the internal profile unless a test explicitly supplies a build constant.
declare const __LINGXI_INTERNAL_BUILD__: boolean;
const internal = typeof __LINGXI_INTERNAL_BUILD__ !== 'undefined'
  ? __LINGXI_INTERNAL_BUILD__ === true
  : typeof process !== 'undefined' && !!process.env?.NODE_TEST_CONTEXT;

export function teamsFeaturesFor(internalBuild: boolean) {
  return Object.freeze({
    localApps: internalBuild,
    localProviders: internalBuild,
    datasetManagement: internalBuild,
    cloudDatasets: true,
  });
}

export const teamsFeatures = teamsFeaturesFor(internal);
