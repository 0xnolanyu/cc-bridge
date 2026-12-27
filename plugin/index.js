// @local/dsh-cc-bridge — config-only DSH bundle.
// This package carries no runtime code of its own: cordis.patch.yml (dsh.bundle.patch)
// mounts one row of DSH's own MCP client that starts cc-msg-bridge's stdio server.
// cc-msg-bridge ships as this package's dependency, so nothing is installed globally.
// Entry point is a stub so npm/GitHub installs resolve cleanly.
export default {};
