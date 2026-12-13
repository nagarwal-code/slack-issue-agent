import { expect, it } from "vitest";
import { z } from "zod";
import { logger } from "../src/logger.js";

it("zod validates", () => {
  expect(z.object({ a: z.string() }).parse({ a: "x" })).toEqual({ a: "x" });
  expect(z.string().safeParse(1).success).toBe(false);
});

it("logger is usable", () => {
  expect(() => logger.info("smoke")).not.toThrow();
});
