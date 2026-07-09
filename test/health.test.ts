import { afterAll, beforeAll, expect, test } from "vitest";
import { createApiHarness, type ApiHarness } from "./api/harness.js";

let harness: ApiHarness;

beforeAll(async () => {
  harness = await createApiHarness();
});

afterAll(async () => {
  await harness.close();
});

test("GET /health returns ok", async () => {
  const res = await harness.app.inject({ method: "GET", url: "/health" });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ status: "ok" });
});
