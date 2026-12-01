// One path segment: letters, digits, `.`, `_`, `-`; no leading dot; max 100
// chars. Import-free, so the client-side add-project modal can share it with
// the server's create. The contract (packages/hub-api/src/projects.ts) holds
// the same rule for the API's own check.
export const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
