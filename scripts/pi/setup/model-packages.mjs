export const ANTIGRAVITY_PROVIDER = "antigravity";
export const ANTIGRAVITY_PACKAGE = "@estebanforge/pi-antigravity-bridge";

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/i;
const GLOBAL_PATTERNS = new Set(["*", "**", "*/*", "**/*"]);

/**
 * True when an enabledModels entry can select a model from `provider`.
 * Bare model IDs stay false: they do not name a provider, and setup writes
 * provider-qualified refs. Global wildcards keep provider packages enabled.
 */
export function hasProviderModel(enabledModels, provider) {
  if (!Array.isArray(enabledModels) || typeof provider !== "string" || !provider) return false;
  const target = provider.toLowerCase();
  return enabledModels.some((ref) => {
    if (typeof ref !== "string") return false;
    const pattern = ref.trim().replace(THINKING_SUFFIX, "");
    if (!pattern) return false;
    if (GLOBAL_PATTERNS.has(pattern)) return true;
    const lower = pattern.toLowerCase();
    return lower === target || lower.startsWith(`${target}/`);
  });
}

export function hasAntigravityModel(enabledModels) {
  return hasProviderModel(enabledModels, ANTIGRAVITY_PROVIDER);
}

/** Package name from an npm source, without a version/range suffix. */
export function npmPackageName(source) {
  if (typeof source !== "string" || !source.startsWith("npm:")) return null;
  const spec = source.slice(4);
  if (!spec) return null;
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    if (slash < 0) return null;
    const versionAt = spec.indexOf("@", slash + 1);
    return versionAt < 0 ? spec : spec.slice(0, versionAt);
  }
  const versionAt = spec.indexOf("@");
  return versionAt <= 0 ? spec : spec.slice(0, versionAt);
}

export function packageEntryName(entry) {
  if (typeof entry === "string") return npmPackageName(entry);
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    return npmPackageName(entry.source);
  }
  return null;
}

/**
 * Remove `packageName` from settings.packages unless `enabledModels` selects
 * `provider`. Pure: returns a new settings object only when something changes.
 */
export function syncProviderPackage(
  settings,
  { provider = ANTIGRAVITY_PROVIDER, packageName = ANTIGRAVITY_PACKAGE } = {},
) {
  const packages = settings?.packages;
  if (packages === undefined) return { settings, changed: false, disabled: false, warning: null };
  if (!Array.isArray(packages)) {
    return {
      settings,
      changed: false,
      disabled: false,
      warning: `settings.packages is not an array; ${provider} package gate skipped`,
    };
  }
  const enabledModels = settings?.enabledModels;
  // Missing/empty enabledModels means Pi has no model scope, so leave packages alone.
  if (!Array.isArray(enabledModels) || enabledModels.length === 0) {
    return { settings, changed: false, disabled: false, warning: null };
  }
  if (hasProviderModel(enabledModels, provider)) {
    return { settings, changed: false, disabled: false, warning: null };
  }
  const kept = packages.filter((entry) => packageEntryName(entry) !== packageName);
  if (kept.length === packages.length) {
    return { settings, changed: false, disabled: false, warning: null };
  }
  return {
    settings: { ...settings, packages: kept },
    changed: true,
    disabled: true,
    warning: null,
  };
}

export function syncAntigravityPackage(settings) {
  return syncProviderPackage(settings, {
    provider: ANTIGRAVITY_PROVIDER,
    packageName: ANTIGRAVITY_PACKAGE,
  });
}