import { buildApp } from "./index";

describe("API rate limiting", () => {
  it("returns 429 for the transactions route after exceeding the stricter limit", async () => {
    const app = await buildApp();

    for (let i = 0; i <= 20; i += 1) {
      const response = await app.inject({
        method: "GET",
        url: "/api/transactions",
      });

      if (response.statusCode === 429) {
        expect(response.statusCode).toBe(429);
        expect(response.json()).toMatchObject({
          error: "Too Many Requests",
          code: "RATE_LIMIT_EXCEEDED",
        });
        return;
      }
    }

    throw new Error("Expected the transactions route to hit the rate limiter");
  });
});
