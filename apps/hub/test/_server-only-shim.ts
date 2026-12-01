// `server-only` exists to fail a client bundle that imports a server module.
// Next resolves it; vitest cannot, and a test is server-side anyway.
export {};
