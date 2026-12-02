import "dotenv/config";
import express from "express";

const app = express();
const localApi = process.env.LOCAL_API_ORIGIN ?? "http://127.0.0.1:3001";
app.get("/api/auth/github/callback", async (request, response) => {
  const code = typeof request.query.code === "string" ? request.query.code : "";
  const state = typeof request.query.state === "string" ? request.query.state : "";
  if (!code || code.length > 2048 || !state || state.length > 4096) return response.status(400).send("Invalid GitHub callback parameters.");
  const destination = new URL("/api/auth/github/callback", localApi);
  destination.searchParams.set("code", code);
  destination.searchParams.set("state", state);
  try {
    const result = await fetch(destination, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const location = result.headers.get("location");
    if (result.status >= 300 && result.status < 400 && location) return response.redirect(result.status, location);
    return response.status(502).send("Local GitHub callback could not be completed.");
  } catch { return response.status(502).send("Local CodeRevive API is unavailable."); }
});
app.use((_request, response) => response.status(404).send("Not found."));
const port = Number(process.env.CALLBACK_RELAY_PORT ?? 3002);
app.listen(port, "127.0.0.1", () => console.log(`GitHub callback-only relay listening on 127.0.0.1:${port}`));
