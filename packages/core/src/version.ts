// The root package.json is this CLI's published manifest, not another package; self-reference needs `exports`.
// eslint-disable-next-line import-x/no-relative-packages
import pkg from "../../../package.json" with { type: "json" }

export const TTT_VERSION = pkg.version
