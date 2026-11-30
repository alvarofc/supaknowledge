declare const __KF_VERSION__: string | undefined;
/** The package version, set by build.mjs; "0.0.0-dev" when running from source. */
export const VERSION = typeof __KF_VERSION__ === "string" ? __KF_VERSION__ : "0.0.0-dev";
