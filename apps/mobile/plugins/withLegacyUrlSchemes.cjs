const {
  AndroidConfig,
  IOSConfig,
  withAndroidManifest,
  withInfoPlist,
} = require("expo/config-plugins");

/** Registers legacy URL scheme aliases on the host app without turning `config.scheme` into an array. */
module.exports = function withLegacyUrlSchemes(config, options = {}) {
  const rawSchemes = Array.isArray(options?.schemes) ? options.schemes : [];
  const schemes = [
    ...new Set(
      rawSchemes
        .filter((scheme) => typeof scheme === "string")
        .map((scheme) => scheme.trim())
        .filter(Boolean),
    ),
  ];
  if (schemes.length === 0) {
    return config;
  }

  let nextConfig = withInfoPlist(config, (modConfig) => {
    for (const scheme of schemes) {
      modConfig.modResults = IOSConfig.Scheme.appendScheme(scheme, modConfig.modResults);
    }
    return modConfig;
  });

  nextConfig = withAndroidManifest(nextConfig, (modConfig) => {
    for (const scheme of schemes) {
      if (!AndroidConfig.Scheme.hasScheme(scheme, modConfig.modResults)) {
        modConfig.modResults = AndroidConfig.Scheme.appendScheme(scheme, modConfig.modResults);
      }
    }
    return modConfig;
  });

  return nextConfig;
};
