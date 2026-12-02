import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const api = "http://localhost:3001/api";
const email = `${randomUUID()}@example.test`;
const password = randomUUID();

async function request(path, options = {}) {
  return fetch(api + path, { ...options, headers: { "content-type": "application/json", ...options.headers } });
}
const body = (method, value, token) => ({ method, body: JSON.stringify(value), headers: token ? { authorization: `Bearer ${token}` } : {} });

const registration = await request("/auth/register", body("POST", { email, password }));
assert.equal(registration.status, 201);
const registered = await registration.json();

const login = await request("/auth/login", body("POST", { email, password }));
assert.equal(login.status, 200);
const session = await login.json();

const logout = await request("/auth/logout", body("POST", {}, session.token));
assert.equal(logout.status, 204);
assert.equal((await request("/projects", { headers: { authorization: `Bearer ${session.token}` } })).status, 401);

const secondLogin = await request("/auth/login", body("POST", { email, password }));
assert.equal(secondLogin.status, 200);
const secondSession = await secondLogin.json();
assert.equal(secondSession.user.id, registered.user.id);

const deletion = await request("/account", body("DELETE", { password }, secondSession.token));
assert.equal(deletion.status, 204);
assert.equal((await request("/auth/login", body("POST", { email, password }))).status, 401);

console.log("PostgreSQL account persistence, logout revocation, and account deletion passed.");
