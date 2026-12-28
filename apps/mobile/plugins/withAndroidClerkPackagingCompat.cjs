const { withAppBuildGradle } = require("expo/config-plugins");

const DUPLICATE_META_INF = "META-INF/versions/9/OSGI-INF/MANIFEST.MF";

// Keeps Android builds working when @clerk/expo's config plugin is omitted while
// @clerk/expo-native-components remains autolinked by package.json.
function addClerkPackagingExclusion(contents) {
  if (contents.includes(DUPLICATE_META_INF)) {
    return contents;
  }
  const packagingMatch =
    contents.match(/packaging\s*\{/) || contents.match(/packagingOptions\s*\{/);
  if (packagingMatch) {
    const blockName = packagingMatch[0].trim().replace(/\s*\{$/, "");
    const exclusion = `${blockName} {\n        resources {\n            excludes += ['${DUPLICATE_META_INF}']\n        }`;
    return contents.replace(new RegExp(`${blockName}\\s*\\{`), exclusion);
  }
  const androidBlockEnd = contents.lastIndexOf("}");
  if (androidBlockEnd === -1) {
    return contents;
  }
  const packagingBlock = `\n    packaging {\n        resources {\n            excludes += ['${DUPLICATE_META_INF}']\n        }\n    }\n`;
  return contents.slice(0, androidBlockEnd) + packagingBlock + contents.slice(androidBlockEnd);
}

function withAndroidClerkPackagingCompat(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    nextConfig.modResults.contents = addClerkPackagingExclusion(nextConfig.modResults.contents);
    return nextConfig;
  });
}

withAndroidClerkPackagingCompat.addClerkPackagingExclusion = addClerkPackagingExclusion;

module.exports = withAndroidClerkPackagingCompat;
